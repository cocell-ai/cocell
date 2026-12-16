import { spawnSync } from 'node:child_process';

export const clusterOptions = {
  context: { type: 'string' },
  namespace: { type: 'string' },
  secret: { type: 'string' },
};

// Keep Secret data out of command arguments, stdout and error messages.
export function secret({ context, namespace, secret }) {
  if (![context, namespace, secret].every((s) => s && !s.startsWith('-')))
    throw new Error('Specify --context, --namespace and --secret');
  function kubectl(args, input) {
    const r = spawnSync(
      'kubectl',
      ['--context', context, '--namespace', namespace, '--request-timeout=12s', ...args],
      { input, encoding: 'utf8', timeout: 20000 },
    );
    if (r.status !== 0)
      throw new Error(
        'Secret operation failed. Check permissions and current resource version before retrying.',
      );
    return r.stdout;
  }
  const resource = JSON.parse(kubectl(['get', 'secret', secret, '-o', 'json']));
  const { data } = resource;
  return {
    read(key) {
      if (typeof data?.[key] !== 'string') throw new Error('Missing Secret field ' + key);
      return Buffer.from(data[key], 'base64').toString('utf8');
    },
    update(values) {
      // replace uses the fetched resourceVersion and fails on concurrent updates.
      for (const [key, value] of Object.entries(values))
        data[key] = Buffer.from(value).toString('base64');
      kubectl(['replace', '-f', '-', '-o', 'name'], JSON.stringify(resource));
    },
  };
}
