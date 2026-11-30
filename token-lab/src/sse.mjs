// SSE 연결 목록. 연결마다 구독 상태(sub)를 붙일 수 있다.
const HEARTBEAT_MS = 15_000;

export class SseHub {
  constructor() {
    this.conns = new Set();
    this.timer = setInterval(() => { for (const c of this.conns) this.#write(c, ': hb\n\n'); }, HEARTBEAT_MS);
    this.timer.unref?.();
  }

  #write(c, text) {
    try { c.res.write(text); } catch { this.conns.delete(c); }
  }

  /** @returns connection object {res, sub} */
  add(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': ok\n\n');
    const c = { res, sub: null };
    this.conns.add(c);
    res.on('close', () => this.conns.delete(c));
    return c;
  }

  send(c, event, data) {
    this.#write(c, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  broadcast(event, data) {
    for (const c of [...this.conns]) this.send(c, event, data);
  }

  close() {
    clearInterval(this.timer);
    for (const c of this.conns) { try { c.res.end(); } catch {} }
    this.conns.clear();
  }
}
