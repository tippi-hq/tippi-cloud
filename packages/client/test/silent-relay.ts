// A hostile relay for tests: it signs every device in, then never answers anything.
export default {
  fetch(): Response {
    const { 0: client, 1: server } = new WebSocketPair();
    server.accept();
    server.addEventListener('message', () => server.send('{"type":"ready"}'), { once: true });
    server.send(JSON.stringify({ type: 'challenge', nonce: 'A'.repeat(43) }));
    const headers = { 'Sec-WebSocket-Protocol': 'tippi-relay.v1' };
    return new Response(null, { status: 101, webSocket: client, headers });
  },
};
