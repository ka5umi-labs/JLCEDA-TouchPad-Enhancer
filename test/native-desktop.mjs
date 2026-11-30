// Run using the installed desktop executable in Electron's Node mode. This
// exercises Windows' actual socket owner, session and SID with a controlled Origin.
import assert from 'node:assert/strict';

const url = 'http://127.0.0.1:47832/v2/gestures';
const signal = AbortSignal.timeout(5000);
for (const origin of ['null', 'https://example.org', 'https://pro.lceda.cn.example.org', 'http://127.0.0.1:1234']) {
	const denied = await fetch(url, { headers: { Origin: origin }, signal });
	assert.equal(denied.status, 404);
}
const headers = { Origin: 'https://client' };
const preflight = await fetch(url, { headers, method: 'OPTIONS', signal });
assert.equal(preflight.status, 204);
const stream = await fetch(url, { headers, signal });
assert.equal(stream.status, 200);
const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
let body = '';
while (!body.includes('data: e\n\n')) {
	const { done, value } = await reader.read();
	if (done) break;
	body += value;
}
assert.match(body, /data: b\n\ndata: p 0 0\.5\n\ndata: p 0\.125 0\n\ndata: e\n\n/);
await reader.cancel();
console.log('Installed EDA executable passed keyless SSE and origin rejection tests');
