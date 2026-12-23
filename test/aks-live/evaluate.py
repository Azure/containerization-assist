"""Explicitly opt-in AKS conformance evidence collection; no Azure provisioning."""

import argparse
import copy
import hashlib
import json
import os
import re
import subprocess
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path


HERE = Path(__file__).resolve().parent
LABEL = 'containerization-assist/run'
ADMISSION_GATE = {'name': 'containerization-assist/admission-only'}
CASES = ('control', 'disallowed-tag', 'missing-probes')
FACTS = ('sku', 'nodeOperatingSystems', 'noLatestV2', 'probesV2',
         'podSecurity', 'defaultRequests', 'defaultTopology')
REASONS = {
    'disallowed-tag': r'Please specify an explicit, versioned image tag\b',
    'missing-probes': r'Container \S+ in your Pod \S+ has no <?(?:readiness|liveness)Probe>?\. Required probes:',
}
UNKNOWN = 'UNKNOWN'
NOT_TESTED = 'NOT_TESTED'


def run(*argv, data=None, timeout=90, env=None):
    try:
        result = subprocess.run(argv, input=json.dumps(data) if data is not None else None,
                                text=True, capture_output=True, timeout=timeout, env=env,
                                check=False)
        return {'code': result.returncode, 'stdout': result.stdout, 'stderr': result.stderr}
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {'code': None, 'stdout': '', 'stderr': str(exc)}


def parsed(result):
    if result['code'] != 0:
        raise ValueError(result['stderr'] or 'command failed')
    return json.loads(result['stdout'])


def evidence(result):
    try:
        return {'status': 'OBSERVED', 'value': parsed(result), 'stderr': result['stderr']}
    except (ValueError, TypeError):
        return {'status': UNKNOWN, 'response': result}


def save(path, value):
    path.write_text(json.dumps(value, indent=2) + '\n')


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_target(path):
    target = json.loads(path.read_text())
    for key in ('name', 'context', 'namespace', 'kubeconfig'):
        if not isinstance(target.get(key), str) or not target[key].strip():
            raise ValueError(f'{path}: {key} is required')
    for key in ('name', 'namespace'):
        if not re.fullmatch(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', target[key]):
            raise ValueError(f'{key} must be a DNS label')
    target['kubeconfig'] = str((path.parent / target['kubeconfig']).resolve())
    facts = target.setdefault('facts', {})
    if not isinstance(facts, dict):
        raise ValueError('facts must be an object')
    for key in FACTS:
        fact = facts.setdefault(key, {'status': UNKNOWN})
        if not isinstance(fact, dict):
            raise ValueError(f'{key}: fact must be an object')
        if fact.get('status') == 'OBSERVED':
            if 'value' not in fact or not fact.get('source') or not fact.get('observedAt'):
                raise ValueError(f'{key}: observed facts require value, source and observedAt')
        elif fact != {'status': UNKNOWN}:
            raise ValueError(f'{key}: use OBSERVED evidence or {{"status":"UNKNOWN"}}')
    target.setdefault('effectiveAssignments', {'status': UNKNOWN})
    target['profilePath'] = str(path.resolve())
    target['profileSha256'] = sha256(path)
    return target


def validator_target(target):
    profile = {'namespace': target['namespace'], 'sku': 'unknown'}
    for key in FACTS:
        fact = target['facts'][key]
        if fact['status'] == 'OBSERVED':
            profile[key] = fact['value']
    return profile


class CA:
    def __init__(self, path):
        self.path = path

    def call(self, operation, input=None, kubeconfig=None):
        if not self.path:
            return {'ok': False, 'error': 'Supply --ca-sdk with validator #855 and verifier #851.'}
        env = dict(os.environ)
        if kubeconfig:
            env['KUBECONFIG'] = str(kubeconfig)
        response = run('node', str(HERE / 'ca-sdk.mjs'), str(self.path),
                       data={'operation': operation, 'input': input}, env=env, timeout=420)
        try:
            prefix = 'CA_SDK_RESULT '
            lines = response['stdout'].splitlines()
            frames = [line[len(prefix):] for line in lines if line.startswith(prefix)]
            if len(frames) != 1:
                raise ValueError('CA adapter did not return exactly one result')
            result = json.loads(frames[0])
            if not isinstance(result, dict) or not isinstance(result.get('ok'), bool):
                raise ValueError('CA returned an invalid Result envelope')
            if response['code'] != 0 and result['ok']:
                raise ValueError('CA process failed after returning a result')
            diagnostics = '\n'.join(line for line in lines if not line.startswith(prefix))
            if diagnostics or response['stderr']:
                result['adapterDiagnostics'] = {'stdout': diagnostics, 'stderr': response['stderr']}
            return result
        except (ValueError, TypeError) as exc:
            return {'ok': False, 'error': str(exc), 'response': response}


class Cluster:
    def __init__(self, target, live, kubeconfig=None):
        self.target = target
        self.live = live
        self.kubeconfig = kubeconfig or target['kubeconfig']

    def __call__(self, *args, **kwargs):
        if not self.live:
            raise ValueError('Cluster operations require --live')
        return run('kubectl', '--kubeconfig', str(self.kubeconfig),
                   '--context', self.target['context'], '--namespace', self.target['namespace'],
                   '--request-timeout=60s', *args, **kwargs)

    def pin(self, path):
        # Keep credentials out of evidence and pin the SDK's default context locally.
        response = self('config', 'view', '--minify', '--flatten', '--raw', '-o', 'json')
        if response['code'] != 0:
            raise ValueError('Cannot load the explicit kubeconfig/context; no workloads submitted')
        config = json.loads(response['stdout'])
        contexts = config.get('contexts', [])
        if len(contexts) != 1 or contexts[0]['name'] != self.target['context']:
            raise ValueError('Kubeconfig did not resolve the exact requested context')
        config['current-context'] = self.target['context']
        with open(path, 'x', opener=lambda p, flags: os.open(p, flags, 0o600)) as out:
            json.dump(config, out)
        self.kubeconfig = path
        return {'context': contexts[0]['name'], 'cluster': contexts[0]['context']['cluster'],
                'server': config['clusters'][0]['cluster']['server'],
                'namespace': self.target['namespace']}


def collect(k):
    facts = {}
    for key, args in {
        'namespace': ('get', 'namespace', k.target['namespace'], '-o', 'json'),
        'resourceQuotas': ('get', 'resourcequotas', '-o', 'json'),
        'limitRanges': ('get', 'limitranges', '-o', 'json'),
    }.items():
        facts[key] = evidence(k(*args))
    facts['callerAccess'] = {}
    permissions = [(verb, resource) for resource in ('pods', 'deployments.apps')
                   for verb in ('create', 'delete', 'get', 'list', 'watch')]
    permissions.extend([('list', 'replicasets.apps'), ('list', 'events'), ('create', 'pods/portforward')])
    for verb, resource in permissions:
        resource_type, _, subresource = resource.partition('/')
        flags = [f'--subresource={subresource}'] if subresource else []
        response = k('auth', 'can-i', verb, resource_type, *flags)
        answer = response['stdout'].strip()
        facts['callerAccess'][f'{verb} {resource}'] = {
            'value': answer if answer in ('yes', 'no') and response['code'] in (0, 1) else UNKNOWN,
            'response': response,
        }
    return facts


def fixtures(template, namespace, name, image, disallowed_image):
    base = copy.deepcopy(template)
    if base.get('apiVersion') != 'v1' or base.get('kind') != 'Pod':
        raise ValueError('Fixture must be one v1 Pod')
    meta = base['metadata']
    if meta.get('namespace') != namespace:
        raise ValueError('Fixture namespace must exactly match target; edit it explicitly first')
    meta['name'] = name
    meta.setdefault('labels', {})[LABEL] = name
    spec = base['spec']
    if len(spec['containers']) != 1 or spec.get('initContainers'):
        raise ValueError('Controlled fixture requires exactly one application container')
    container = spec['containers'][0]
    if not container.get('readinessProbe') or not container.get('livenessProbe'):
        raise ValueError('Control must contain readiness and liveness probes')
    container['image'] = image
    base['spec']['schedulingGates'] = [ADMISSION_GATE]
    requests = {}
    for case in CASES:
        request = copy.deepcopy(base)
        request['metadata']['name'] += '-' + case
        c = request['spec']['containers'][0]
        if case == 'disallowed-tag':
            c['image'] = disallowed_image
        if case == 'missing-probes':
            del c['readinessProbe'], c['livenessProbe']
        requests[case] = request
    runtime = copy.deepcopy(base)
    del runtime['spec']['schedulingGates']
    deployment = {
        'apiVersion': 'apps/v1', 'kind': 'Deployment',
        'metadata': copy.deepcopy(base['metadata']),
        'spec': {'replicas': 1, 'selector': {'matchLabels': {LABEL: name}},
                 'template': {'metadata': {key: copy.deepcopy(meta[key]) for key in ('labels', 'annotations') if key in meta},
                              'spec': runtime['spec']}},
    }
    requests['runtime-control'] = deployment
    return requests


def repository(image):
    ref = image.split('@')[0]
    return ref.rsplit(':', 1)[0] if ':' in ref.rsplit('/', 1)[-1] else ref


def prediction(result, case='control'):
    if not result.get('ok') or not isinstance(result.get('value', {}).get('findings'), list):
        return UNKNOWN
    findings = result['value']['findings']
    rules = {'disallowed-tag': ('safeguards.no-latest.v2',),
             'missing-probes': ('safeguards.readinessProbe.v2', 'safeguards.livenessProbe.v2')}
    if case in rules:
        findings = [f for f in findings if f['ruleId'] in rules[case]]
    if any(f['category'] == 'admission' and f['status'] == 'fail' for f in findings):
        return 'DENY'
    if any(f['category'] == 'admission' and f['status'] == 'unknown' for f in findings):
        return UNKNOWN
    return 'NO_KNOWN_DENIAL'


def gatekeeper_reasons(case, stderr):
    denial = re.search(r'admission webhook "validation\.gatekeeper\.sh" denied the request:[ \t]*', stderr, re.I)
    if not denial:
        return []
    reasons = []
    for line in stderr[denial.end():].strip().splitlines():
        text = line.strip()
        if not text:
            continue
        if reasons and not text.startswith('['):
            break  # Only bracketed constraint messages continue the denial on subsequent lines.
        message = re.sub(r'^\[[^\]]+\]\s*', '', text)
        expected = case in REASONS and bool(re.match(REASONS[case], message, re.I))
        reasons.append({'text': text, 'expected': expected})
    return reasons


def decision(case, response):
    if response['code'] == 0:
        return 'ADMITTED'
    stderr = response['stderr']
    reasons = gatekeeper_reasons(case, stderr)
    if reasons:
        if all(r['expected'] for r in reasons):
            return 'DENIED_EXPECTED_POLICY'
        if any(r['expected'] for r in reasons):
            return 'DENIED_MIXED_POLICIES'
        return 'DENIED_OTHER_POLICY'
    if re.search(r'exceeded quota|failed quota|must specify .+limit', stderr, re.I):
        return 'QUOTA_ERROR'
    if re.search(r'admission webhook .* denied the request:|violates PodSecurity', stderr, re.I):
        return 'DENIED_OTHER_POLICY'
    if re.search(r'cannot (?:create|get|list|delete)|Unauthorized|must be logged in', stderr, re.I):
        return 'ACCESS_ERROR'
    if '(AlreadyExists)' in stderr:
        return 'NAME_COLLISION'
    return 'UNKNOWN_ERROR'


def changes(before, after, path=''):
    if isinstance(before, dict) and isinstance(after, dict):
        result = []
        for key in sorted(before.keys() | after.keys()):
            field = path + '/' + key.replace('~', '~0').replace('/', '~1')
            if field in ('/status', '/metadata/uid', '/metadata/resourceVersion',
                         '/metadata/creationTimestamp', '/metadata/managedFields'):
                continue
            if key not in before:
                result.append({'path': field, 'after': after[key]})
            elif key not in after:
                result.append({'path': field, 'before': before[key]})
            else:
                result.extend(changes(before[key], after[key], field))
        return result
    if before != after:
        return [{'path': path, 'before': before, 'after': after}]
    return []


def comparison(predicted, observed):
    if predicted == UNKNOWN or observed in ('ACCESS_ERROR', 'QUOTA_ERROR', 'UNKNOWN_ERROR', 'NAME_COLLISION', NOT_TESTED):
        return UNKNOWN
    if observed in ('DENIED_OTHER_POLICY', 'DENIED_MIXED_POLICIES'):
        return 'OTHER_POLICY_REQUIRES_REVIEW'
    if (predicted == 'DENY') == (observed == 'DENIED_EXPECTED_POLICY'):
        return 'CONSISTENT_WITH_CHECKED_RULES'
    return 'DISCREPANCY'


def owned(request, returned):
    meta = returned.get('metadata', {})
    return (isinstance(meta, dict) and returned.get('kind') == request['kind'] and
            meta.get('name') == request['metadata']['name'] and
            meta.get('namespace') == request['metadata']['namespace'] and
            isinstance(meta.get('labels'), dict) and
            meta.get('labels', {}).get(LABEL) == request['metadata']['labels'][LABEL] and
            bool(meta.get('uid')))


def unknown_cleanup(request):
    meta = request['metadata']
    return {'status': UNKNOWN, 'kind': request['kind'], 'namespace': meta['namespace'], 'name': meta['name'],
            'reason': 'No confirmed creation UID; inspect the exact run name'}


def cleanup(k, request, returned):
    if not owned(request, returned):
        return unknown_cleanup(request)
    meta = returned['metadata']
    prefix, resource = ('/api/v1', 'pods') if request['kind'] == 'Pod' else ('/apis/apps/v1', 'deployments')
    uri = f"{prefix}/namespaces/{meta['namespace']}/{resource}/{meta['name']}"
    response = k('delete', '--raw', uri, '-f', '-', data={
        'apiVersion': 'v1', 'kind': 'DeleteOptions',
        'preconditions': {'uid': meta['uid']}, 'propagationPolicy': 'Foreground',
    })
    result = {'status': UNKNOWN, 'uid': meta['uid'], 'response': response}
    if response['code'] == 0:
        waited = k('wait', '--for=delete', f"{resource}/{meta['name']}", '--timeout=90s', timeout=100)
        result.update(status='DELETED' if waited['code'] == 0 else UNKNOWN, wait=waited)
    return result


def has_admission_gate(obj):
    spec = obj.get('spec') if isinstance(obj, dict) else None
    gates = spec.get('schedulingGates') if isinstance(spec, dict) else None
    return isinstance(gates, list) and ADMISSION_GATE in gates


def admission(k, case, request, record):
    returned = None
    for stage, flags in (('dryRun', ['--dry-run=server']), ('actual', [])):
        response = k('create', *flags, '-f', '-', '-o', 'json', data=request)
        observed = decision(case, response)
        observation = {'decision': observed, 'response': response,
                       'observedAt': datetime.now(timezone.utc).isoformat(),
                       'comparison': comparison(record['prediction'], observed)}
        record[stage] = observation
        if observed.startswith('DENIED_'):
            observation['gatekeeperReasons'] = gatekeeper_reasons(case, response['stderr'])
        if response['code'] == 0:
            obj = evidence(response)
            observation['object'] = obj
            if obj['status'] == 'OBSERVED' and isinstance(obj['value'], dict):
                observation['mutations'] = changes(request, obj['value'])
                if stage == 'actual':
                    returned = obj['value']
            else:
                observation['comparison'] = UNKNOWN
            if request['kind'] == 'Pod' and not has_admission_gate(obj.get('value')):
                observation['safetyError'] = 'Admission-only scheduling gate not confirmed'
        if stage == 'dryRun' and request['kind'] == 'Pod' and (
                observed == 'UNKNOWN_ERROR' or observation.get('safetyError')):
            record['actual'] = {'decision': NOT_TESTED, 'comparison': UNKNOWN,
                                'reason': 'Dry-run did not confirm the admission-only scheduling gate'}
            return None
        if stage == 'actual' and (observed == 'UNKNOWN_ERROR' or (observed == 'ADMITTED' and not returned)):
            record['cleanup'] = unknown_cleanup(request)
    return returned


def runtime(k, ca, request, created, endpoints, report):
    name = request['metadata']['name']
    report.update(status=NOT_TESTED, persistence=NOT_TESTED, workloadIdentity=NOT_TESTED, httpPodUid=UNKNOWN)
    if not owned(request, created):
        report['reason'] = 'Cannot verify ownership of the created Deployment'
        return
    report['verification'] = []
    for endpoint in endpoints:
        report['verification'].append(ca.call('verify', {
            'deploymentName': name, 'namespace': k.target['namespace'],
            'checks': ['pods', 'health'], 'httpEndpoint': endpoint,
        }, kubeconfig=k.kubeconfig))
    report['deployment'] = evidence(k('get', 'deployment', name, '-o', 'json'))
    selector = f'{LABEL}={request["metadata"]["labels"][LABEL]}'
    report['replicaSets'] = evidence(k('get', 'replicasets', '-l', selector, '-o', 'json'))
    report['pods'] = evidence(k('get', 'pods', '-l', selector, '-o', 'json'))
    report['events'] = evidence(k('get', 'events', '--field-selector',
                                  f'involvedObject.uid={created["metadata"]["uid"]}', '-o', 'json'))
    report['revision'] = UNKNOWN
    report['imageDigests'] = []
    if any(report[key]['status'] != 'OBSERVED' for key in ('deployment', 'replicaSets', 'pods')):
        report['status'] = UNKNOWN
        return
    live = report['deployment']['value']
    revision = live.get('metadata', {}).get('annotations', {}).get('deployment.kubernetes.io/revision')
    report['revision'] = revision or UNKNOWN
    uid = created['metadata']['uid']
    sets = [rs for rs in report['replicaSets']['value']['items']
            if any(o.get('controller') and o['uid'] == uid for o in rs['metadata'].get('ownerReferences', [])) and
            rs['metadata'].get('annotations', {}).get('deployment.kubernetes.io/revision') == revision]
    set_uids = {rs['metadata']['uid'] for rs in sets}
    image = request['spec']['template']['spec']['containers'][0]['image']
    app_name = request['spec']['template']['spec']['containers'][0]['name']
    current_pods = set()
    for pod in report['pods']['value']['items']:
        meta = pod['metadata']
        rs_uid = next((o['uid'] for o in meta.get('ownerReferences', []) if o.get('controller')), None)
        if meta.get('deletionTimestamp') or rs_uid not in set_uids:
            continue
        current_pods.add((meta['name'], meta['uid'], rs_uid))
        report.setdefault('podEvents', {})[pod['metadata']['name']] = evidence(k(
            'get', 'events', '--field-selector', f'involvedObject.uid={pod["metadata"]["uid"]}', '-o', 'json'))
        statuses = pod.get('status', {}).get('containerStatuses', [])
        app = next((s for s in statuses if s['name'] == app_name), {})
        intended = any(c['name'] == app_name and c['image'] == image for c in pod['spec']['containers'])
        digest = app.get('imageID', UNKNOWN)
        report['imageDigests'].append({'pod': pod['metadata']['name'], 'podUid': pod['metadata']['uid'],
                                      'imageID': digest, 'intendedImage': intended,
                                      'ready': app.get('ready', False)})
    matched_uids = []
    for endpoint, result in zip(endpoints, report['verification']):
        value = result.get('value', {}) if result.get('ok') else {}
        rollout = value.get('status', {})
        http = value.get('httpCheck', {})
        if (value.get('ready') and rollout.get('uid') == uid and rollout.get('revision') == revision
                and http.get('status') == 'pass' and 200 <= http.get('statusCode', 0) < 300
                and http.get('path') == endpoint['path'] and http.get('port') == endpoint['port']
                and (http.get('podName'), http.get('podUid'), http.get('replicaSetUid')) in current_pods):
            matched_uids.append(http['podUid'])
    ready = bool(endpoints) and len(matched_uids) == len(endpoints)
    digests = report['imageDigests']
    same = owned(request, live) and live['metadata']['uid'] == uid
    if same and revision and ready and len(set(matched_uids)) == 1:
        report['httpPodUid'] = matched_uids[0]
    report['status'] = 'VERIFIED' if same and revision and ready and digests and all(
        d['intendedImage'] and d['ready'] and re.search(r'sha256:[0-9a-f]{64}$', d['imageID'])
        for d in digests) else 'NOT_VERIFIED'


def table(report):
    lines = ['# AKS conformance evidence', '', f"Live checks: {report['liveStatus']}", '',
             '| Target | Case | CA prediction | Server dry-run | Actual admission | Dry-run / actual comparison |',
             '| --- | --- | --- | --- | --- | --- |']
    for target in report['targets']:
        for case, record in target['cases'].items():
            dry = record.get('dryRun', {}).get('decision', NOT_TESTED)
            actual = record.get('actual', {}).get('decision', NOT_TESTED)
            dry_compared = record.get('dryRun', {}).get('comparison', UNKNOWN)
            compared = record.get('actual', {}).get('comparison', UNKNOWN)
            lines.append(f"| {target['profile']['name']} | [{case}]({record['requestFile']}) | {record['prediction']} | {dry} | {actual} | {dry_compared} / {compared} |")
    for target in report['targets']:
        lines.extend(['', f"{target['profile']['name']} runtime: {target['runtime']['status']}. "
                      'Persistence and workload identity: NOT_TESTED.', ''])
    lines += ['No overall admission guarantee follows from NO_KNOWN_DENIAL.',
              'Read report.json for provenance, unknown facts, independent errors, mutations and cleanup.']
    return '\n'.join(lines) + '\n'


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--live', action='store_true', help='authorize workload create/delete on the supplied targets')
    parser.add_argument('--target', type=Path, action='append', required=True)
    parser.add_argument('--fixture', type=Path, default=HERE / 'manifests/control.json')
    parser.add_argument('--image', required=True, help='operator-tested Linux control image, preferably digest-pinned')
    parser.add_argument('--disallowed-image', required=True, help='same repository with explicit lowercase :latest and no digest')
    parser.add_argument('--http-path', action='append', required=True)
    parser.add_argument('--http-port', type=int, default=8080)
    parser.add_argument('--ca-sdk', type=Path)
    parser.add_argument('--ca-revision', default=UNKNOWN)
    parser.add_argument('--ca-artifact', type=Path, help='optional original package tarball for SHA-256 provenance')
    parser.add_argument('--application-evidence', type=Path, help='operator-supplied source revision, changes and build/local HTTP evidence JSON')
    parser.add_argument('--out', type=Path, required=True, help='new evidence directory')
    args = parser.parse_args(argv)
    if not 1 <= args.http_port <= 65535 or any(not re.fullmatch(r'/[A-Za-z0-9._~!$&\'()*+,;=:@/-]*', p)
                                              or p.startswith('//') for p in args.http_path):
        parser.error('Supply a container port and absolute application paths without host/query/fragment')
    if args.image == args.disallowed_image or not re.search(r'(@sha256:[0-9a-f]{64}|:(?!latest$)[\w.-]+)$', args.image):
        parser.error('Control requires a pinned digest or non-latest tag, distinct from the negative image')
    if repository(args.image) != repository(args.disallowed_image) or '@' in args.disallowed_image:
        parser.error('Negative image must change only the tag in the control repository, without a digest')
    if not args.disallowed_image.endswith(':latest'):
        parser.error('Negative image requires explicit lowercase :latest to exercise noLatestV2')
    try:
        targets = [load_target(path) for path in args.target]
        if len({t['name'] for t in targets}) != len(targets):
            raise ValueError('Target names must be unique')
        template = json.loads(args.fixture.read_text())
        application = json.loads(args.application_evidence.read_text()) if args.application_evidence else {'status': UNKNOWN}
        sdk_hash = sha256(args.ca_sdk) if args.ca_sdk else UNKNOWN
        artifact_hash = sha256(args.ca_artifact) if args.ca_artifact else UNKNOWN
        requests = [fixtures(template, t['namespace'], 'ca-' + uuid.uuid4().hex[:12],
                             args.image, args.disallowed_image) for t in targets]
        args.out.mkdir(parents=True, exist_ok=False)
    except (ValueError, OSError) as exc:
        parser.error(str(exc))
    report = {'started': datetime.now(timezone.utc).isoformat(),
              'liveStatus': NOT_TESTED, 'ca': {'revision': args.ca_revision,
              'sdkPath': str(args.ca_sdk.resolve()) if args.ca_sdk else UNKNOWN,
              'sdkEntrypointSha256': sdk_hash, 'artifactSha256': artifact_hash},
              'application': {'source': 'OPERATOR_SUPPLIED', 'evidence': application},
              'fixtureSha256': sha256(args.fixture), 'targets': []}
    ca = CA(args.ca_sdk)
    capability = ca.call('capabilities')
    report['ca']['capabilities'] = capability
    compatible = capability.get('ok') and all(capability.get('value', {}).get(k) for k in ('validator', 'verifier'))
    valid = True
    for target, bundle in zip(targets, requests):
        record = {'profile': target, 'profileSource': 'OPERATOR_SUPPLIED', 'cases': {},
                  'runtime': {'status': NOT_TESTED, 'persistence': NOT_TESTED, 'workloadIdentity': NOT_TESTED}}
        report['targets'].append(record)
        for case, request in bundle.items():
            stem = f'{target["name"]}-{case}'
            save(args.out / f'{stem}.json', request)
            result = ca.call('validate', {'renderedYaml': json.dumps(request), 'target': validator_target(target),
                                         'imageOperatingSystems': target.get('imageOperatingSystems', {})})
            record['cases'][case] = {'requestFile': f'{stem}.json', 'validator': result, 'prediction': prediction(result, case)}
            valid &= bool(result.get('ok')) and isinstance(result.get('value', {}).get('findings'), list)
    try:
        save(args.out / 'report.json', report)
        if args.live:
            if not compatible or not valid or not args.ca_revision.strip() or args.ca_revision == UNKNOWN:
                report['blocker'] = 'Live run needs successful validation, explicit CA revision and compatible #855/#851 artifact'
                return 2
            report['liveStatus'] = 'ATTEMPTED'
            with tempfile.TemporaryDirectory(prefix='ca-conformance-') as tmp:
                for target, bundle, record in zip(targets, requests, report['targets']):
                    k = Cluster(target, args.live)
                    try:
                        record['resolvedTarget'] = k.pin(Path(tmp) / target['name'])
                        record['observations'] = collect(k)
                        for case, request in bundle.items():
                            entry = record['cases'][case]
                            created = None
                            try:
                                created = admission(k, case, request, entry)
                                save(args.out / 'report.json', report)
                                if created and case == 'runtime-control':
                                    runtime(k, ca, request, created,
                                            [{'port': args.http_port, 'path': p} for p in args.http_path], record['runtime'])
                            finally:
                                if created:
                                    entry['cleanup'] = cleanup(k, request, created)
                                save(args.out / 'report.json', report)
                    except (ValueError, KeyError, TypeError, OSError) as exc:
                        record['error'] = str(exc)
            complete = all(t['runtime']['status'] == 'VERIFIED' and not t.get('error') and all(
                c.get('actual', {}).get('comparison') == 'CONSISTENT_WITH_CHECKED_RULES' and
                c.get('dryRun', {}).get('comparison') == 'CONSISTENT_WITH_CHECKED_RULES' and
                not c.get('actual', {}).get('safetyError') and
                (c['actual']['decision'] != 'ADMITTED' or c.get('cleanup', {}).get('status') == 'DELETED')
                for c in t['cases'].values())
                for t in report['targets'])
            return 0 if complete else 1
        return 0 if valid else 2
    finally:
        save(args.out / 'report.json', report)
        (args.out / 'results.md').write_text(table(report))


if __name__ == '__main__':
    raise SystemExit(main())
