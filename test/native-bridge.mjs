import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const helper = spawn(process.argv[2], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
const lines = createInterface({ input: helper.stdout });
try {
	const [key] = await Promise.race([
		once(lines, 'line'),
		once(helper, 'exit').then(() => { throw new Error('Test listener could not start on port 47832'); }),
	]);
	assert.match(key, /^[0-9a-f]{32}$/);
	const url = 'http://127.0.0.1:47832/v1/';
	const signal = AbortSignal.timeout(5000);
	const denied = await fetch(url + 'invalid', { signal });
	assert.equal(denied.status, 404);
	const v2 = 'http://127.0.0.1:47832/v2/';
	assert.equal((await fetch(v2 + 'status', { signal })).status, 204);
	for (const origin of ['null', 'https://example.org', 'https://pro.lceda.cn', 'http://127.0.0.1:47832']) {
		// Even an allowed Origin sent by a non-EDA process must be rejected.
		const response = await fetch(v2 + 'gestures', { headers: { Origin: origin }, signal });
		assert.equal(response.status, 404);
	}
	const preflight = await fetch(url + key, { method: 'OPTIONS', signal });
	assert.equal(preflight.status, 204);
	assert.equal(preflight.headers.get('Access-Control-Allow-Private-Network'), 'true');
	// Exercise the same EventSource interface as the extension, twice to verify cleanup.
	for (let i = 0; i < 2; ++i) {
		const source = new EventSource(url + key);
		try {
			const messages = [];
			const ended = new Promise((resolve, reject) => {
				source.onmessage = event => {
					messages.push(event.data);
					if (event.data === 'e') resolve();
				};
				source.onerror = () => reject(new Error('Stream failed'));
			});
			await Promise.race([ended, once(signal, 'abort').then(() => { throw new Error('Stream timeout'); })]);
			assert.deepEqual(messages, ['b', 'p 0 0.5', 'p 0.125 0', 'e']);
		}
		finally { source.close(); }
	}
	if (process.argv[3]) {
		const script = fileURLToPath(new URL('./native-desktop.mjs', import.meta.url));
		const client = spawnSync(process.argv[3], [script], {
			env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, stdio: 'inherit', timeout: 10000,
		});
		if (client.error) throw client.error;
		assert.equal(client.status, 0, 'Desktop client handshake');
	}
	console.log('Loopback authentication, SSE gesture delivery and reconnect passed');
}
finally {
	lines.close();
	helper.kill();
}
