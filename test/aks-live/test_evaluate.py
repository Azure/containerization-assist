"""Offline regression tests. No az, kubectl, Docker, credentials or network."""

import copy
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import evaluate


GATEKEEPER = 'admission webhook "validation.gatekeeper.sh" denied the request: '
TAG_REASON = "Please specify an explicit, versioned image tag such as '1.0' for container web."
PROBE_REASON = 'Container <web> in your Pod <app> has no <livenessProbe>. Required probes: [livenessProbe readinessProbe]'


def result(value='', error=''):
    text = value if isinstance(value, str) else json.dumps(value)
    return subprocess.CompletedProcess([], bool(error), text, error)


class LiveEval(unittest.TestCase):
    def test_bad_profile_prevents_both_runs(self):
        def fake(*args, **kwargs):
            if args[:3] == ('az', 'aks', 'show'):
                sku = 'Automatic' if 'auto' in args else 'Base'
                return result({'id': '/subscriptions/sub/resourceGroups/rg', 'sku': {'name': sku},
                               'provisioningState': 'Succeeded'})
            if 'safeguards' in args:
                return result([{'properties': {'level': 'Enforce', 'provisioningState': 'Succeeded'}}])
            if 'get-credentials' in args:
                return result()
            if 'get' in args and 'namespace' in args:
                return result({'metadata': {}})
            self.fail(f'unexpected call: {args}')

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'evidence.json'
            argv = ['eval', '--live', '--automatic', 'rg', 'auto', 'ns', '--standard', 'rg', 'std', 'ns',
                    '--standard-profile', 'off', '--out', str(path)]
            with patch.object(sys, 'argv', argv), patch.object(evaluate, 'run', fake):
                self.assertEqual(evaluate.main(), 1)
            evidence = json.loads(path.read_text())
            self.assertIn('observed enforce', evidence['targets']['standard']['error'])
            self.assertEqual(evidence['targets']['automatic']['admission'], {})

    def test_single_fault_pairs_and_denial_attribution(self):
        base = evaluate.pod('web', 'localhost:5000/python:3.13', 'disk')
        for effective in ('off', 'enforce', 'excluded'):
            def fake(*args, data=None, **kwargs):
                if args[0] == 'delete':
                    return result()
                c = data['spec']['containers'][0]
                self.assertTrue(data['spec']['schedulingGates'])
                if effective == 'enforce' and c['image'].endswith(':latest'):
                    return result(error=GATEKEEPER + '[image-constraint] ' + TAG_REASON)
                if effective == 'enforce' and 'readinessProbe' not in c:
                    return result(error=GATEKEEPER + '[probe-constraint] ' + PROBE_REASON)
                return result(data)

            records = {}
            evaluate.admission(fake, base, effective, records)
            self.assertTrue(all(r['passed'] for r in records.values()))
            control = records['control']['request']
            latest = copy.deepcopy(control)
            latest['spec']['containers'][0]['image'] = 'localhost:5000/python:latest'
            self.assertEqual(latest, records['latest']['request'])
            self.assertIn('create', records['no-probes'])
            self.assertIn('dryRun', records['no-probes'])
        self.assertEqual(evaluate.decision('latest', result(error='Forbidden: cannot create pods')), 'error')
        self.assertEqual(evaluate.decision('latest', result(error='denied the request: quota exceeded')), 'error')
        self.assertNotIn('schedulingGates', base['spec'])

    def test_unrelated_admission_denials_do_not_credit_safeguards(self):
        for case, stderr in [
            ('latest', 'Error from server (Forbidden): violates PodSecurity "restricted:latest": runAsNonRoot'),
            ('latest', GATEKEEPER + '[allowed-registries] image python:latest is not from an allowed registry'),
            ('latest', 'admission webhook "other.example.org" denied the request: ' + TAG_REASON),
            ('latest', 'Warning: ' + TAG_REASON + '\n' + GATEKEEPER + 'quota exceeded'),
            ('no-probes', GATEKEEPER + '[image-policy] image probe:v2 is not allowed'),
            ('no-probes', GATEKEEPER + TAG_REASON),
        ]:
            with self.subTest(case=case, stderr=stderr):
                self.assertEqual(evaluate.decision(case, result(error=stderr)), 'error')

    def test_failed_wait_captures_pod_before_cleanup_and_preserves_readiness_error(self):
        base = evaluate.pod('web', 'python:3.13', 'web')
        pod_status = {'metadata': {'uid': 'web-uid'}, 'status': {'containerStatuses': [
            {'name': 'web', 'state': {'waiting': {'reason': 'ImagePullBackOff'}}}]}}
        for snapshot in (result(pod_status), result(error='Forbidden: cannot get pods')):
            with self.subTest(snapshot=snapshot):
                calls = []

                def fake(*args, data=None, **kwargs):
                    calls.append(args[:2])
                    if args[:2] == ('get', 'storageclass'):
                        return result({'reclaimPolicy': 'Delete', 'provisioner': 'disk.csi.azure.com'})
                    if args[0] == 'create':
                        return result(data)
                    if args[0] == 'wait':
                        return result(error='timed out waiting for pod/web to become Ready')
                    if args[:2] == ('get', 'pod/web'):
                        return snapshot
                    if args[:2] == ('get', 'events') or args[0] == 'delete':
                        return result()
                    self.fail(f'unexpected call: {args}')

                report = {}
                with self.assertRaisesRegex(RuntimeError, 'timed out waiting for pod/web'):
                    evaluate.runtime(fake, base, 'managed-csi', None, report)
                self.assertLess(calls.index(('get', 'pod/web')), calls.index(('delete', 'pod/web')))
                self.assertEqual(calls[-1], ('delete', 'persistentvolumeclaim/web'))
                if snapshot.returncode:
                    self.assertEqual(report['podStatusErrors']['pod/web'], snapshot.stderr)
                else:
                    self.assertEqual(report['pods'], [pod_status])

    def test_runtime_requires_data_after_replacement_and_cleans_up(self):
        for lose_data in (False, True):
            deleted = []
            exchange = []
            base = evaluate.pod('web', 'python:3.13', 'web', 'identity')
            base['metadata']['namespace'] = 'ns'

            def fake(*args, data=None, **kwargs):
                if args[:2] == ('get', 'storageclass'):
                    return result({'reclaimPolicy': 'Delete', 'provisioner': 'disk.csi.azure.com'})
                if args[0] == 'create':
                    return result({'metadata': {'uid': data['metadata']['name'], 'name': data['metadata']['name']}})
                if args[:2] == ('get', '--raw'):
                    return result('' if lose_data and '-next:' in args[-1] else 'marker')
                if args[:2] == ('get', 'events'):
                    return result('events')
                if args[0] == 'get':
                    return result({'metadata': {'name': args[1]}})
                if args[0] == 'delete':
                    deleted.append(args[1])
                if args[0] == 'exec' and args[-1] == evaluate.IDENTITY:
                    exchange.append(args[1])
                return result()

            report = {}
            with patch.object(evaluate.uuid, 'uuid4') as random_id:
                random_id.return_value.hex = 'marker'
                if lose_data:
                    with self.assertRaisesRegex(ValueError, 'marker'):
                        evaluate.runtime(fake, base, 'managed-csi', 'identity', report)
                else:
                    evaluate.runtime(fake, base, 'managed-csi', 'identity', report)
            self.assertEqual(report['http'], 'passed')
            self.assertEqual(report['persistence'], 'failed' if lose_data else 'passed')
            self.assertEqual(exchange, [] if lose_data else ['web-next'])
            self.assertEqual(deleted, ['pod/web', 'pod/web-next', 'persistentvolumeclaim/web'])

    def test_gradient_cluster_reuse_and_creation(self):
        script = Path(__file__).resolve().parents[2] / 'scripts/ensure-eval-cluster.sh'
        with tempfile.TemporaryDirectory() as tmp:
            az = Path(tmp) / 'az'
            az.write_text('''#!/bin/bash
echo "$*" >> "$LOG"
case "$1 $2" in
  'aks list') echo -e "$ROWS";;
  'aks show') echo "$SKU";;
esac
''')
            az.chmod(0o755)
            k = Path(tmp) / 'kubectl'
            k.write_text('#!/bin/bash\nexit 0\n')
            k.chmod(0o755)
            (Path(tmp) / 'kubelogin').symlink_to(k)
            log = Path(tmp) / 'log'
            env = dict(os.environ, PATH=tmp + ':' + os.environ['PATH'], LOG=str(log),
                       SKU='Automatic', AGENT_EVAL_CLUSTER='bench')
            for rows, sku, expected in [('bench\tSucceeded\tBase', 'Automatic', 'bench-2'),
                                        ('bench\tSucceeded\tAutomatic', 'Automatic', 'bench'),
                                        ('bench\tSucceeded\tAutomatic', 'Base', None)]:
                log.write_text('')
                proc = subprocess.run(['bash', script], env=dict(env, ROWS=rows, SKU=sku), capture_output=True, text=True)
                if not expected:
                    self.assertNotEqual(proc.returncode, 0)
                    self.assertNotIn('get-credentials', log.read_text())
                    continue
                self.assertEqual(proc.stdout.strip(), 'RESOLVED_CLUSTER=' + expected, proc.stderr)
                self.assertEqual('--sku automatic' in log.read_text(), expected == 'bench-2')
