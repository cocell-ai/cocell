import { request as http } from 'node:http';
import { request as https } from 'node:https';
import { connectionOptions, token } from './transport.ts';
import { loadClientConfig } from './client.ts';
export { openExec } from './client.ts';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T = any>(path: string, method = 'GET', data?: object) {
  loadClientConfig();
  const { url, tls } = connectionOptions('/v1/' + path);
  const secure = url.protocol === 'wss:';
  url.protocol = secure ? 'https:' : 'http:';
  const credential = token(
    process.env.COCELL_DEVICE_TOKEN !== undefined ? 'COCELL_DEVICE_TOKEN' : 'COCELL_WEB_TOKEN',
  );
  const body = data ? JSON.stringify(data) : undefined;
  return new Promise<T>((resolve, reject) => {
    const req = (secure ? https : http)(
      url,
      {
        ...tls,
        method,
        signal: AbortSignal.timeout(20000),
        headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('error', reject);
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > 16 << 20) return res.destroy(Error('Response too large'));
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const result = JSON.parse(Buffer.concat(chunks).toString());
            if (res.statusCode !== 200) reject(new ApiError(res.statusCode || 502, result.error || 'Request failed'));
            else resolve(result);
          } catch {
            reject(Error('Unexpected Server response: ' + res.statusCode));
          }
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}
