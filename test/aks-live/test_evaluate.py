"""Offline only: mocked cluster/tool responses never establish live conformance."""

import copy
import io
import json
import shutil
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import patch

import evaluate as e


def response(value=None, error='', code=None):
    return {'code': (1 if error else 0) if code is None else code,
            'stdout': json.dumps(value) if value is not None else '', 'stderr': error}


def finding(category, status, rule='safeguards.no-latest.v2'):
    return {'ok': True, 'value': {'findings': [{'category': category, 'status': status, 'ruleId': rule}]}}


GATEKEEPER = 'admission webhook "validation.gatekeeper.sh" denied the request: '
TAG = GATEKEEPER + '[tag] Please specify an explicit, versioned image tag for container web.'
PROBES = GATEKEEPER + '[probes] Container <web> in your Pod <app> has no <livenessProbe>. Required probes: [livenessProbe readinessProbe]'


class Conformance(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.target_path = self.root / 'target.json'
        self.target_path.write_bytes((e.HERE / 'target.example.json').read_bytes())
        self.target = e.load_target(self.target_path)
        self.template = json.loads((e.HERE / 'manifests/control.json').read_text())
        self.requests = e.fixtures(self.template, 'ca-conformance', 'ca-run',
                                   'registry:5000/python:3.13', 'registry:5000/python:latest')

    def args(self, *extra):
        return ['--target', str(self.target_path), '--image', 'python:3.13',
                '--disallowed-image', 'python:latest', '--http-path', '/',
                '--out', str(self.root / 'out'), *extra]

    def test_default_offline_and_missing_ca_never_touch_cluster(self):
        with patch.object(e, 'run', side_effect=AssertionError('external command')):
            self.assertEqual(e.main(self.args()), 2)
        report = json.loads((self.root / 'out/report.json').read_text())
        self.assertEqual(report['liveStatus'], e.NOT_TESTED)
        self.assertEqual(report['targets'][0]['runtime']['status'], e.NOT_TESTED)
        self.assertTrue(all(c['prediction'] == e.UNKNOWN for c in report['targets'][0]['cases'].values()))
        self.assertEqual(len(list((self.root / 'out').glob('automatic-*.json'))), 4)
        with self.assertRaisesRegex(ValueError, '--live'):
            e.Cluster(self.target, False)('create', '-f', '-')
        with patch.object(e.CA, 'call', return_value={'ok': True, 'value': {
                'validator': True, 'verifier': True, 'findings': []}}), \
                patch.object(e, 'run', side_effect=AssertionError('external command')):
            self.assertEqual(e.main(self.args('--out', str(self.root / 'compatible-offline'))), 0)
        compatible = json.loads((self.root / 'compatible-offline/report.json').read_text())
        self.assertEqual(compatible['liveStatus'], e.NOT_TESTED)

    def test_live_requires_compatible_tool_and_successful_validation_before_kubectl(self):
        with patch.object(e, 'run', side_effect=AssertionError('external command')):
            self.assertEqual(e.main(self.args('--live', '--ca-revision', 'test-revision')), 2)
        report = json.loads((self.root / 'out/report.json').read_text())
        self.assertIn('compatible', report['blocker'])
        self.assertEqual(report['liveStatus'], e.NOT_TESTED)

    def test_negative_image_requires_explicit_lowercase_latest_before_external_calls(self):
        for index, negative in enumerate(('example/control:2.0', 'example/control:Latest', 'example/control')):
            with self.subTest(negative=negative):
                out = self.root / f'out-{index}'
                stderr = io.StringIO()
                with redirect_stderr(stderr), \
                        patch.object(e, 'run', side_effect=AssertionError('external command')), \
                        patch.object(e.CA, 'call', side_effect=AssertionError('SDK call')), \
                        self.assertRaises(SystemExit) as caught:
                    e.main(self.args('--live', '--image', 'example/control:1.0',
                                     '--disallowed-image', negative, '--out', str(out)))
                self.assertEqual(caught.exception.code, 2)
                self.assertIn('explicit lowercase :latest', stderr.getvalue())
                self.assertFalse(out.exists())

    def test_latest_variant_can_be_admitted_for_non_enforcing_profiles(self):
        for profile, status in (('warn', 'warn'), ('off', 'not-applicable'), ('excluded', 'not-applicable')):
            with self.subTest(profile=profile):
                record = {'prediction': e.prediction(finding('admission', status), 'disallowed-tag')}
                request = self.requests['disallowed-tag']
                e.admission(lambda *args, **kwargs: response(kwargs['data']),
                            'disallowed-tag', request, record)
                self.assertEqual(record['prediction'], 'NO_KNOWN_DENIAL')
                for stage in ('dryRun', 'actual'):
                    self.assertEqual(record[stage]['decision'], 'ADMITTED')
                    self.assertEqual(record[stage]['comparison'], 'CONSISTENT_WITH_CHECKED_RULES')

    def test_optional_standard_preserves_independent_profiles(self):
        standard = copy.deepcopy(self.target)
        standard.update(name='standard', context='standard-context')
        standard['facts']['sku'] = {'status': 'OBSERVED', 'value': 'Standard',
                                    'source': 'mock only', 'observedAt': 'mock time'}
        standard['facts']['noLatestV2'] = {'status': 'OBSERVED', 'value': {'mode': 'off'},
                                           'source': 'mock only', 'observedAt': 'mock time'}
        path = self.root / 'standard.json'
        e.save(path, standard)
        inputs = []

        def sdk(_self, operation, input=None, **kwargs):
            if operation == 'validate':
                inputs.append(input)
            return {'ok': True, 'value': {'findings': [], 'validator': True, 'verifier': True}}

        with patch.object(e.CA, 'call', sdk), patch.object(e, 'run', side_effect=AssertionError('cluster operation')):
            self.assertEqual(e.main(self.args('--target', str(path))), 0)
        report = json.loads((self.root / 'out/report.json').read_text())
        self.assertEqual([t['profile']['name'] for t in report['targets']], ['automatic', 'standard'])
        self.assertEqual(inputs[0]['target'], {'namespace': 'ca-conformance', 'sku': 'unknown'})
        self.assertEqual(inputs[4]['target']['sku'], 'Standard')
        self.assertEqual(inputs[4]['target']['noLatestV2'], {'mode': 'off'})
        markdown = (self.root / 'out/results.md').read_text()
        header, _, rows = markdown.partition('| --- | --- | --- | --- | --- | --- |\n')
        self.assertIn('| Target | Case |', header)
        self.assertEqual(len(rows.split('\n\n', 1)[0].splitlines()), 8)
        self.assertIn('| standard |', rows.split('\n\n', 1)[0])

    def test_exact_context_namespace_and_private_sdk_config(self):
        config = {'contexts': [{'name': self.target['context'], 'context': {'cluster': 'expected'}}],
                  'clusters': [{'name': 'expected', 'cluster': {'server': 'https://expected.invalid'}}],
                  'users': [{'name': 'caller', 'user': {'token': 'not-for-evidence'}}],
                  'current-context': 'wrong-default'}
        calls = []

        def fake(*argv, **kwargs):
            calls.append(argv)
            return response(config)

        k = e.Cluster(self.target, True)
        with patch.object(e, 'run', fake):
            observed = k.pin(self.root / 'pinned')
            k('get', 'pods', '-o', 'json')
        for call in calls:
            self.assertEqual(call[call.index('--context') + 1], self.target['context'])
            self.assertEqual(call[call.index('--namespace') + 1], 'ca-conformance')
            self.assertNotIn('use-context', call)
        self.assertEqual(calls[-1][2], str(self.root / 'pinned'))
        self.assertNotIn('not-for-evidence', json.dumps(observed))
        pinned = json.loads((self.root / 'pinned').read_text())
        self.assertEqual(pinned['current-context'], self.target['context'])
        self.assertEqual((self.root / 'pinned').stat().st_mode & 0o777, 0o600)
        self.assertNotIn('namespace', pinned['contexts'][0]['context'])
        config['contexts'][0]['name'] = 'wrong'
        with patch.object(e, 'run', fake), self.assertRaisesRegex(ValueError, 'exact requested context'):
            k.pin(self.root / 'wrong')

    @unittest.skipUnless(shutil.which('kubectl'), 'local kubectl binary unavailable')
    def test_local_kubeconfig_selection_without_network_or_credentials(self):
        config = {'apiVersion': 'v1', 'kind': 'Config', 'current-context': 'wrong-default',
                  'contexts': [{'name': name, 'context': {'cluster': name, 'user': 'not-executed'}}
                               for name in ('wrong-default', self.target['context'])],
                  'clusters': [{'name': name, 'cluster': {'server': 'https://127.0.0.1:1'}}
                               for name in ('wrong-default', self.target['context'])],
                  'users': [{'name': 'not-executed', 'user': {'exec': {
                      'apiVersion': 'client.authentication.k8s.io/v1beta1', 'command': 'must-not-execute'}}}]}
        source = self.root / 'local-kubeconfig'
        e.save(source, config)
        self.target['kubeconfig'] = str(source)
        k = e.Cluster(self.target, True)
        observed = k.pin(self.root / 'pinned-local')
        self.assertEqual(observed['context'], self.target['context'])
        self.assertEqual(observed['cluster'], self.target['context'])
        self.assertEqual(json.loads(source.read_text()), config)

    def test_no_namespace_rewrite_and_one_defect_per_case(self):
        with self.assertRaisesRegex(ValueError, 'exactly match'):
            e.fixtures(self.template, 'other', 'ca-run', 'python:3.13', 'python:latest')
        control = self.requests['control']['spec']
        tag = copy.deepcopy(control)
        tag['containers'][0]['image'] = 'registry:5000/python:latest'
        self.assertEqual(tag, self.requests['disallowed-tag']['spec'])
        probes = copy.deepcopy(control)
        del probes['containers'][0]['readinessProbe'], probes['containers'][0]['livenessProbe']
        self.assertEqual(probes, self.requests['missing-probes']['spec'])
        self.assertIn('schedulingGates', control)
        self.assertNotIn('schedulingGates', self.requests['runtime-control']['spec']['template']['spec'])

    def test_unknown_profile_and_namespace_scoped_denials_are_not_global_gates(self):
        self.assertEqual(e.validator_target(self.target), {'namespace': 'ca-conformance', 'sku': 'unknown'})
        self.target['facts']['noLatestV2'] = {'status': 'OBSERVED', 'source': 'captured assignment',
                                            'observedAt': '2026-12-18T00:00:00Z',
                                            'value': {'mode': 'warn', 'excludedNamespaces': ['excluded']}}
        e.save(self.target_path, self.target)
        reloaded = e.load_target(self.target_path)
        self.assertEqual(e.validator_target(reloaded)['noLatestV2']['mode'], 'warn')
        self.assertEqual(e.validator_target(reloaded)['noLatestV2']['excludedNamespaces'], ['excluded'])
        k = e.Cluster(self.target, True)
        with patch.object(e, 'run', return_value=response(error='Forbidden: cannot list')):
            collected = e.collect(k)
        self.assertEqual(collected['namespace']['status'], e.UNKNOWN)
        self.assertEqual(collected['resourceQuotas']['status'], e.UNKNOWN)
        self.assertEqual(collected['limitRanges']['status'], e.UNKNOWN)
        self.assertTrue(all(a['value'] == e.UNKNOWN for a in collected['callerAccess'].values()))

    def test_policy_attribution_not_runtime_or_unrelated_denial(self):
        self.assertEqual(e.decision('disallowed-tag', response(error=TAG)), 'DENIED_EXPECTED_POLICY')
        self.assertEqual(e.decision('missing-probes', response(error=PROBES)), 'DENIED_EXPECTED_POLICY')
        for error, decision in [
            ('Forbidden: cannot create pods', 'ACCESS_ERROR'),
            ('Forbidden: exceeded quota: compute', 'QUOTA_ERROR'),
            (GATEKEEPER + '[registry] image python:latest is not allowed', 'DENIED_OTHER_POLICY'),
            (PROBES, 'DENIED_OTHER_POLICY'),
            ('Warning: Please specify an explicit, versioned image tag\n' + GATEKEEPER + 'other reason', 'DENIED_OTHER_POLICY'),
            ('violates PodSecurity "restricted:latest": runAsNonRoot', 'DENIED_OTHER_POLICY'),
            ('ImagePullBackOff', 'UNKNOWN_ERROR'),
        ]:
            with self.subTest(error=error):
                self.assertEqual(e.decision('disallowed-tag', response(error=error)), decision)
        self.assertEqual(e.prediction(finding('runtime-prerequisite', 'fail')), 'NO_KNOWN_DENIAL')
        self.assertEqual(e.prediction(finding('admission', 'fail', 'pss.privileged'), 'disallowed-tag'), 'NO_KNOWN_DENIAL')
        self.assertEqual(e.comparison('DENY', 'QUOTA_ERROR'), e.UNKNOWN)
        self.assertEqual(e.comparison('DENY', 'DENIED_OTHER_POLICY'), 'OTHER_POLICY_REQUIRES_REVIEW')

    def test_access_checks_query_subresource_and_cleanup_verbs(self):
        calls = []
        k = e.Cluster(self.target, True)

        def fake(*args, **kwargs):
            calls.append(args)
            if '--subresource=portforward' in args:
                return {'code': 1, 'stdout': 'no\n', 'stderr': ''}
            return {'code': 0, 'stdout': 'yes\n', 'stderr': ''}

        with patch.object(e, 'run', fake):
            access = e.collect(k)['callerAccess']
        self.assertTrue(any(c[-3:] == ('create', 'pods', '--subresource=portforward') for c in calls))
        self.assertEqual(access['create pods/portforward']['value'], 'no')
        for resource in ('pods', 'deployments.apps'):
            for verb in ('get', 'list', 'watch'):
                self.assertIn(f'{verb} {resource}', access)

    def test_mixed_gatekeeper_reasons_in_either_order_require_review(self):
        tag = TAG[len(GATEKEEPER):]
        other = '[registry] unapproved registry'
        for reasons in ((tag, other), (other, tag)):
            denied = response(error=GATEKEEPER + '\n'.join(reasons))
            record = {'prediction': 'DENY'}
            e.admission(lambda *args, **kwargs: denied, 'disallowed-tag', self.requests['disallowed-tag'], record)
            for stage in ('dryRun', 'actual'):
                self.assertEqual(record[stage]['decision'], 'DENIED_MIXED_POLICIES')
                self.assertEqual(record[stage]['comparison'], 'OTHER_POLICY_REQUIRES_REVIEW')
                self.assertEqual(record[stage]['gatekeeperReasons'],
                                 [{'text': r, 'expected': r == tag} for r in reasons])

    def test_unconfirmed_dry_run_gate_never_creates_pod(self):
        request = self.requests['disallowed-tag']
        ungated = copy.deepcopy(request)
        del ungated['spec']['schedulingGates']
        for dry in (response(ungated), response(), response([]), response(error='unexpected EOF')):
            with self.subTest(dry=dry), patch.object(e, 'run', return_value=dry) as run:
                record = {'prediction': 'DENY'}
                self.assertIsNone(e.admission(e.Cluster(self.target, True), 'disallowed-tag', request, record))
                run.assert_called_once()
                self.assertIn('--dry-run=server', run.call_args.args)
                self.assertEqual(record['actual']['decision'], e.NOT_TESTED)
                self.assertNotIn('cleanup', record)

    def test_gate_lost_only_on_actual_create_records_failure_and_retains_cleanup_uid(self):
        def verify_runtime(k, ca, request, created, endpoints, report):
            report['status'] = 'VERIFIED'

        for lose_gate in (False, True):
            deleted = []

            def kubectl(*args, data=None, **kwargs):
                if 'create' in args:
                    obj = copy.deepcopy(data)
                    obj['metadata']['uid'] = 'uid-' + obj['metadata']['name']
                    if lose_gate and '--dry-run=server' not in args and obj['metadata']['name'].endswith('-disallowed-tag'):
                        obj['spec']['schedulingGates'] = []
                    return response(obj)
                if '--raw' in args:
                    deleted.append(data['preconditions']['uid'])
                return response({})

            out = self.root / str(lose_gate)
            with self.subTest(lose_gate=lose_gate), patch.object(e.Cluster, 'pin', return_value={}), \
                    patch.object(e, 'collect', return_value={}), patch.object(e, 'run', kubectl), \
                    patch.object(e.CA, 'call', return_value={'ok': True, 'value': {
                        'validator': True, 'verifier': True, 'findings': []}}), patch.object(e, 'runtime', verify_runtime):
                self.assertEqual(e.main(self.args('--live', '--ca-revision', 'mock', '--out', str(out))), int(lose_gate))
            case = json.loads((out / 'report.json').read_text())['targets'][0]['cases']['disallowed-tag']
            self.assertEqual('safetyError' in case['actual'], lose_gate)
            self.assertEqual(case['cleanup']['status'], 'DELETED')
            self.assertIn(case['actual']['object']['value']['metadata']['uid'], deleted)

    def test_ambiguous_create_records_exact_manual_cleanup_target(self):
        request = self.requests['runtime-control']
        for final in (response(error='unexpected EOF'), {'code': None, 'stdout': '', 'stderr': 'timeout'}, response()):
            record = {'prediction': 'NO_KNOWN_DENIAL'}
            with patch.object(e, 'run', side_effect=[response(request), final]) as run:
                self.assertIsNone(e.admission(e.Cluster(self.target, True), 'runtime-control', request, record))
                self.assertEqual(run.call_count, 2)
            cleanup = record['cleanup']
            self.assertEqual((cleanup['status'], cleanup['kind'], cleanup['namespace'], cleanup['name']),
                             (e.UNKNOWN, 'Deployment', 'ca-conformance', request['metadata']['name']))
        self.assertEqual(e.decision('control', response(error='Error from server (AlreadyExists): name exists')), 'NAME_COLLISION')

    def test_dry_run_and_actual_results_and_mutations_are_independent(self):
        request = self.requests['control']
        mutated = copy.deepcopy(request)
        mutated['spec']['priorityClassName'] = 'target-default'
        calls = []

        def fake(*args, **kwargs):
            calls.append(args)
            return response(mutated) if '--dry-run=server' in args else response(error='Forbidden: exceeded quota')

        record = {'prediction': 'NO_KNOWN_DENIAL'}
        self.assertIsNone(e.admission(fake, 'control', request, record))
        self.assertEqual(record['dryRun']['decision'], 'ADMITTED')
        self.assertEqual(record['actual']['decision'], 'QUOTA_ERROR')
        self.assertEqual(record['dryRun']['mutations'], [{'path': '/spec/priorityClassName', 'after': 'target-default'}])
        self.assertEqual(len(calls), 2)
        self.assertEqual(record['actual']['comparison'], e.UNKNOWN)

    def test_denied_dry_run_does_not_hide_actual_admission_discrepancy(self):
        request = self.requests['disallowed-tag']
        record = {'prediction': 'DENY'}
        with patch.object(e, 'run', side_effect=[response(error=TAG), response(request)]):
            e.admission(e.Cluster(self.target, True), 'disallowed-tag', request, record)
        self.assertEqual(record['dryRun']['comparison'], 'CONSISTENT_WITH_CHECKED_RULES')
        self.assertEqual(record['actual']['comparison'], 'DISCREPANCY')

    def test_cleanup_uses_creation_uid_precondition_never_labels_or_namespace_delete(self):
        request = self.requests['control']
        created = copy.deepcopy(request)
        created['metadata']['uid'] = 'created-uid'
        calls = []

        def fake(*args, **kwargs):
            calls.append((args, kwargs))
            return response({})

        self.assertEqual(e.cleanup(fake, request, created)['status'], 'DELETED')
        self.assertEqual(calls[0][0][:2], ('delete', '--raw'))
        self.assertEqual(calls[0][1]['data']['preconditions'], {'uid': 'created-uid'})
        self.assertIn('/namespaces/ca-conformance/pods/ca-run-control', calls[0][0][2])
        calls.clear()
        created['metadata']['namespace'] = 'other'
        self.assertEqual(e.cleanup(fake, request, created)['status'], e.UNKNOWN)
        self.assertEqual(calls, [])
        self.assertEqual(e.cleanup(fake, request, {})['status'], e.UNKNOWN)
        created['metadata']['namespace'] = request['metadata']['namespace']
        with patch.object(e, 'run', return_value=response(error='UID precondition failed')):
            result = e.cleanup(e.Cluster(self.target, True), request, created)
        self.assertEqual(result['status'], e.UNKNOWN)
        self.assertNotIn('wait', result)

    def test_runtime_requires_current_revision_digest_and_actual_http(self):
        request = self.requests['runtime-control']
        created = copy.deepcopy(request)
        created['metadata'].update(uid='deployment-uid', annotations={'deployment.kubernetes.io/revision': '2'})
        current_set = {'metadata': {'uid': 'rs', 'annotations': {'deployment.kubernetes.io/revision': '2'},
                                    'ownerReferences': [{'uid': 'deployment-uid', 'controller': True}]}}
        pod = {'metadata': {'name': 'current', 'uid': 'pod-uid', 'ownerReferences': [{'uid': 'rs', 'controller': True}]},
               'spec': request['spec']['template']['spec'],
               'status': {'containerStatuses': [{'name': 'web', 'ready': True, 'imageID': 'containerd://sha256:' + 'a' * 64}]}}
        verify = {'ok': True, 'value': {'ready': True, 'status': {'revision': '2', 'uid': 'deployment-uid'},
                                       'httpCheck': {'status': 'pass', 'statusCode': 200, 'port': 8080, 'path': '/',
                                                     'podName': 'current', 'podUid': 'pod-uid', 'replicaSetUid': 'rs'}}}
        for variant in ('valid', 'old-revision', 'foreign-pod', 'missing-digest', 'http-not-tested', 'http-error',
                        'unknown-pods', 'missing-uid', 'wrong-rs', 'wrong-pod', 'wrong-deployment', 'wrong-path',
                        'two-serving-pods'):
            with self.subTest(variant=variant):
                rs = copy.deepcopy(current_set)
                p = copy.deepcopy(pod)
                v = copy.deepcopy(verify)
                if variant == 'old-revision':
                    rs['metadata']['annotations']['deployment.kubernetes.io/revision'] = '1'
                if variant == 'foreign-pod':
                    p['metadata']['ownerReferences'][0]['uid'] = 'foreign-rs'
                if variant == 'missing-digest':
                    del p['status']['containerStatuses'][0]['imageID']
                if variant == 'http-not-tested':
                    v['value']['httpCheck'] = {'status': 'not-tested'}
                if variant == 'http-error':
                    v['value']['httpCheck'] = {'status': 'fail', 'statusCode': 503}
                if variant == 'missing-uid':
                    del v['value']['httpCheck']['podUid']
                if variant == 'wrong-rs':
                    v['value']['httpCheck']['replicaSetUid'] = 'another-rs'
                if variant == 'wrong-pod':
                    v['value']['httpCheck']['podUid'] = 'another-pod'
                if variant == 'wrong-deployment':
                    v['value']['status']['uid'] = 'another-deployment'
                if variant == 'wrong-path':
                    v['value']['httpCheck']['path'] = '/different'

                endpoints = [{'port': 8080, 'path': '/'}]
                results = [v]
                pods = [p]
                if variant == 'two-serving-pods':
                    second = copy.deepcopy(p)
                    second['metadata'].update(name='second', uid='second-uid')
                    pods.append(second)
                    endpoints.append({'port': 8080, 'path': '/health'})
                    other = copy.deepcopy(v)
                    other['value']['httpCheck'].update(path='/health', podName='second', podUid='second-uid')
                    results.append(other)

                def fake(*args, **kwargs):
                    if 'deployment' in args:
                        return response(created)
                    if 'replicasets' in args:
                        return response({'items': [rs]})
                    if 'pods' in args:
                        return response(error='Forbidden: cannot list pods') if variant == 'unknown-pods' else response({'items': pods})
                    return response({'items': []})

                report = {}
                with patch.object(e.CA, 'call', side_effect=results), patch.object(e, 'run', fake):
                    e.runtime(e.Cluster(self.target, True), e.CA(None), request, created, endpoints, report)
                expected = 'VERIFIED' if variant in ('valid', 'two-serving-pods') else 'NOT_VERIFIED'
                self.assertEqual(report['status'], e.UNKNOWN if variant == 'unknown-pods' else expected)
                self.assertEqual(report['persistence'], e.NOT_TESTED)
                if variant == 'two-serving-pods':
                    self.assertEqual(report['httpPodUid'], e.UNKNOWN)
                if variant == 'valid':
                    self.assertEqual(report['httpPodUid'], 'pod-uid')
                    self.assertEqual(report['revision'], '2')
                    self.assertEqual(report['imageDigests'][0]['imageID'], 'containerd://sha256:' + 'a' * 64)

    def test_end_to_end_mock_admission_failure_runtime_evidence_and_cleanup(self):
        self.target['facts']['sku'] = {'status': 'OBSERVED', 'value': 'Automatic', 'source': 'mock', 'observedAt': 'mock'}
        e.save(self.target_path, self.target)
        created = {}
        calls = []

        def sdk(_self, operation, input=None, kubeconfig=None):
            if operation == 'capabilities':
                return {'ok': True, 'value': {'validator': True, 'verifier': True}}
            if operation == 'validate':
                obj = json.loads(input['renderedYaml'])
                if obj['metadata']['name'].endswith('disallowed-tag'):
                    return finding('admission', 'fail')
                if obj['metadata']['name'].endswith('missing-probes'):
                    return finding('admission', 'fail', 'safeguards.readinessProbe.v2')
                return {'ok': True, 'value': {'findings': []}}
            self.assertEqual(json.loads(Path(kubeconfig).read_text())['current-context'], self.target['context'])
            return {'ok': True, 'value': {'ready': False, 'status': {'revision': '1'},
                                        'httpCheck': {'status': 'not-tested'}}}

        def kubectl(*args, data=None, **kwargs):
            calls.append((args, data))
            self.assertEqual(args[args.index('--context') + 1], self.target['context'])
            self.assertEqual(args[args.index('--namespace') + 1], 'ca-conformance')
            if 'config' in args:
                return response({'contexts': [{'name': self.target['context'], 'context': {'cluster': 'mock'}}],
                                 'clusters': [{'name': 'mock', 'cluster': {'server': 'https://mock.invalid'}}]})
            if 'can-i' in args:
                return {'code': 0, 'stdout': 'yes\n', 'stderr': ''}
            if 'create' in args:
                if data['metadata']['name'].endswith('disallowed-tag'):
                    return response(error=TAG)
                if data['metadata']['name'].endswith('missing-probes'):
                    return response(error=PROBES)
                obj = copy.deepcopy(data)
                obj['metadata'].update(uid='owned-uid', annotations={'deployment.kubernetes.io/revision': '1'})
                created[obj['kind']] = obj
                return response(obj)
            if 'deployment' in args:
                return response(created['Deployment'])
            if 'namespace' in args:
                return response(error='Forbidden: cannot get namespaces')
            if 'replicasets' in args:
                return response({'items': [{'metadata': {'uid': 'rs', 'annotations': {'deployment.kubernetes.io/revision': '1'},
                                                        'ownerReferences': [{'uid': 'owned-uid'}]}}]})
            if 'pods' in args:
                return response({'items': [{'metadata': {'name': 'pod', 'uid': 'pod-uid', 'ownerReferences': [{'uid': 'rs'}]},
                                           'spec': created['Deployment']['spec']['template']['spec'],
                                           'status': {'containerStatuses': [{'name': 'web', 'state': {'waiting': {'reason': 'ImagePullBackOff'}}}]}}]})
            return response({'items': []})

        with patch.object(e.CA, 'call', sdk), patch.object(e, 'run', kubectl):
            self.assertEqual(e.main(self.args('--live', '--ca-revision', 'mock-only')), 1)
        target = json.loads((self.root / 'out/report.json').read_text())['targets'][0]
        self.assertEqual(target['observations']['namespace']['status'], e.UNKNOWN)
        self.assertEqual(target['cases']['disallowed-tag']['actual']['comparison'], 'CONSISTENT_WITH_CHECKED_RULES')
        self.assertEqual(target['runtime']['status'], 'NOT_VERIFIED')
        self.assertIn('ImagePullBackOff', json.dumps(target['runtime']['pods']))
        self.assertEqual(target['runtime']['workloadIdentity'], e.NOT_TESTED)
        deletions = [(args, data) for args, data in calls if 'delete' in args and '--raw' in args]
        self.assertEqual(len(deletions), 2)
        self.assertTrue(all(data['preconditions']['uid'] == 'owned-uid' for _, data in deletions))
        self.assertEqual(target['cases']['runtime-control']['cleanup']['status'], 'DELETED')


class Adapter(unittest.TestCase):
    def test_supplied_sdk_contract_and_missing_exports_without_ca_dependencies(self):
        with tempfile.TemporaryDirectory() as tmp:
            sdk = Path(tmp) / 'sdk.mjs'
            sdk.write_text('console.log("SDK import diagnostic");\n'
                           'export const validateDeploymentArtifacts = async input => ({ok:true,value:input});\n'
                           'export const verifyDeploy = async input => ({ok:true,value:input});\n'
                           'export const tools = {verifyDeploy: {schema: {shape: {httpEndpoint: {}}}}};\n')
            ca = e.CA(sdk)
            self.assertEqual(ca.call('capabilities')['value'], {'validator': True, 'verifier': True})
            input = {'renderedYaml': '{}', 'target': {'sku': 'unknown', 'namespace': 'explicit'}}
            self.assertEqual(ca.call('validate', input)['value'], input)
            self.assertIn('SDK import diagnostic', ca.call('validate', input)['adapterDiagnostics']['stdout'])
            sdk.write_text('export const verifyDeploy = async () => ({ok:true,value:{}});\n')
            self.assertFalse(ca.call('capabilities')['value']['validator'])
            self.assertFalse(ca.call('capabilities')['value']['verifier'])
            self.assertFalse(ca.call('validate', input)['ok'])


if __name__ == '__main__':
    unittest.main()
