// Túnel de páginas: o Termux conecta DE SAÍDA em /tunel; GET /p/<slug>/... é repassado até ele.
// Passa GET/HEAD e, só em /p/<slug>/api/..., POST com JSON pequeno e limite por IP.
// Quem decide o que é público é o Termux (docas com 'publico': true; POST exige também 'api_publica': true).
import { WebSocketServer } from 'ws';
import { tokenValido, registrarFalha, excedeuFalhas } from './seguranca.js';

const TIMEOUT_MS = Number(process.env.TUNEL_TIMEOUT_MS) || 20000;
const MAX_PENDENTES = 20;
const PING_MS = 25000;
const HEADERS_OK = ['content-type', 'etag', 'last-modified', 'content-language', 'location'];
const MAX_CORPO_POST = 16 * 1024;
const POST_POR_MIN = Number(process.env.TUNEL_POST_POR_MIN) || 120;
const POST_GLOBAL_POR_MIN = Number(process.env.TUNEL_POST_GLOBAL_POR_MIN) || 600;
const JANELA_MS = 60000;
const CAMINHO_API = /^[/]api[/][A-Za-z0-9._~/-]*$/;
const QUERY_OK = /^[?][A-Za-z0-9._~%&=+-]{0,200}$/;

export function criarTunel() {
  let socket = null;
  let desde = null;
  let proximo = 0;
  const pendentes = new Map();
  const janelas = new Map();
  const global = { inicio: 0, n: 0 };
  const online = () => !!socket && socket.readyState === socket.OPEN;
  const estado = () => ({ online: online(), desde, pendentes: pendentes.size });

  function limpar(motivo) {
    for (const [id, p] of pendentes) {
      clearTimeout(p.timer);
      p.reject(Object.assign(new Error(motivo), { codigo: 502 }));
      pendentes.delete(id);
    }
  }

  function pedir(dados) {
    return new Promise((resolve, reject) => {
      if (!online()) return reject(Object.assign(new Error('offline'), { codigo: 503 }));
      if (pendentes.size >= MAX_PENDENTES) return reject(Object.assign(new Error('ocupado'), { codigo: 429 }));
      const id = 't' + (++proximo);
      const timer = setTimeout(() => {
        pendentes.delete(id);
        reject(Object.assign(new Error('tempo'), { codigo: 504 }));
      }, TIMEOUT_MS);
      timer.unref();
      pendentes.set(id, { resolve, reject, timer });
      try { socket.send(JSON.stringify({ id, tipo: 'http', ...dados })); }
      catch (e) { clearTimeout(timer); pendentes.delete(id); reject(e); }
    });
  }

  function anexar(ws) {
    if (socket && socket !== ws) {
      const antigo = socket;
      socket = null;
      limpar('substituida');
      try { antigo.close(4000, 'substituida'); } catch {}
    }
    socket = ws;
    desde = new Date().toISOString();
    ws.vivo = true;
    ws.on('pong', () => { ws.vivo = true; });
    ws.on('message', dados => {
      ws.vivo = true;
      let msg;
      try { msg = JSON.parse(dados.toString()); } catch { return; }
      const p = msg && pendentes.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pendentes.delete(msg.id);
      if (msg.erro) p.reject(Object.assign(new Error('erro na fabrica'), { codigo: 502 }));
      else p.resolve(msg.resultado || {});
    });
    ws.on('close', () => {
      if (socket === ws) { socket = null; desde = null; limpar('desconectou'); }
    });
    ws.on('error', () => {});
  }

  function instalar(servidorHttp) {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
    servidorHttp.on('upgrade', (req, sock, head) => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname !== '/tunel') return;
      if (excedeuFalhas(req)) { sock.write('HTTP/1.1 429 Too Many Requests\r\n\r\n'); sock.destroy(); return; }
      const auth = String(req.headers.authorization || '');
      const doCabecalho = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      if (!tokenValido(doCabecalho)) {
        registrarFalha(req);
        sock.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        sock.destroy();
        return;
      }
      wss.handleUpgrade(req, sock, head, ws => {
        anexar(ws);
        console.log('[tunel] Termux conectado.');
      });
    });
    const batida = setInterval(() => {
      if (!socket) return;
      if (socket.vivo === false) { try { socket.terminate(); } catch {} return; }
      socket.vivo = false;
      try { socket.ping(); } catch {}
    }, PING_MS);
    batida.unref();
    return wss;
  }

  function texto(res, headers, status, msg) {
    res.writeHead(status, { ...headers, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(msg);
  }

  // Erros do POST saem em JSON, porque o cliente do jogo le o campo 'erro'.
  function json(res, headers, status, msg) {
    res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ erro: msg }));
  }

  function ipDe(req) {
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    return (xff || (req.socket && req.socket.remoteAddress) || 'desconhecido').slice(0, 60);
  }

  // Limite de POST por IP e um teto global (rede de seguranca se o IP for forjado).
  function excedeuPost(req) {
    const agora = Date.now();
    if (janelas.size > 5000) for (const [k, v] of janelas) if (agora - v.inicio > JANELA_MS) janelas.delete(k);
    if (agora - global.inicio > JANELA_MS) { global.inicio = agora; global.n = 0; }
    global.n++;
    const ip = ipDe(req);
    let j = janelas.get(ip);
    if (!j || agora - j.inicio > JANELA_MS) { j = { inicio: agora, n: 0 }; janelas.set(ip, j); }
    j.n++;
    return j.n > POST_POR_MIN || global.n > POST_GLOBAL_POR_MIN;
  }

  function lerCorpo(req) {
    return new Promise((resolve, reject) => {
      const declarado = Number(req.headers['content-length']);
      if (Number.isFinite(declarado) && declarado > MAX_CORPO_POST) return reject(Object.assign(new Error('grande'), { codigo: 413 }));
      const partes = [];
      let total = 0;
      let feito = false;
      const fim = (erro, buf) => { if (feito) return; feito = true; if (erro) reject(erro); else resolve(buf); };
      req.on('data', d => {
        total += d.length;
        if (total > MAX_CORPO_POST) return fim(Object.assign(new Error('grande'), { codigo: 413 }));
        partes.push(d);
      });
      req.on('end', () => fim(null, Buffer.concat(partes)));
      req.on('error', () => fim(Object.assign(new Error('leitura'), { codigo: 400 })));
      req.on('close', () => fim(Object.assign(new Error('cancelado'), { codigo: 400 })));
    });
  }

  function devolver(req, res, headers, r) {
    const saida = { ...headers, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
    for (const k of HEADERS_OK) if (r.headers && typeof r.headers[k] === 'string') saida[k] = r.headers[k].slice(0, 500);
    const status = Number(r.status) >= 200 && Number(r.status) < 600 ? Number(r.status) : 502;
    res.writeHead(status, saida);
    res.end(req.method === 'HEAD' ? undefined : Buffer.from(String(r.corpo || ''), 'base64'));
  }

  async function atenderPost(req, res, m, headers) {
    const slug = m && m[1];
    const resto = (m && m[2]) || '';
    if (!slug || !CAMINHO_API.test(resto) || resto.includes('..')) return json(res, headers, 404, 'Só /p/<doca>/api/... aceita POST.');
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) return json(res, headers, 415, 'Só application/json.');
    if (excedeuPost(req)) return json(res, headers, 429, 'Muitos pedidos. Espere um pouco.');
    const bruto = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    const q = QUERY_OK.test(bruto) ? bruto : '';
    try {
      const corpo = await lerCorpo(req);
      const r = await pedir({ slug, caminho: resto + q, metodo: 'POST', accept: 'application/json', content_type: 'application/json', corpo: corpo.toString('base64') });
      return devolver(req, res, headers, r);
    } catch (e) {
      const c = e.codigo || 502;
      const msg = c === 503 ? 'A Fábrica está offline no momento.' : c === 429 ? 'Muitos pedidos ao mesmo tempo.' : c === 504 ? 'A Fábrica demorou a responder.' : c === 413 ? 'Pedido grande demais.' : c === 400 ? 'Pedido inválido.' : 'Falha ao enviar o pedido.';
      if (c === 413) {
        res.once('finish', () => req.destroy());
        return json(res, { ...headers, Connection: 'close' }, c, msg);
      }
      return json(res, headers, c, msg);
    }
  }

  async function atender(req, res, pathname, headers) {
    const m = pathname.match(/^[/]p[/]([a-z0-9][a-z0-9-]*)([/].*)?$/);
    if (req.method === 'POST') return await atenderPost(req, res, m, headers);
    if (!m) return texto(res, headers, 404, 'não encontrado');
    const slug = m[1];
    const q = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
    let resto = m[2];
    if (!resto) {
      if (!req.url.split('?')[0].endsWith('/')) { res.writeHead(302, { ...headers, Location: '/p/' + slug + '/' + q }); return res.end(); }
      resto = '/';
    }
    try {
      const r = await pedir({ slug, caminho: resto + q, metodo: req.method, accept: String(req.headers.accept || '*/*').slice(0, 200) });
      return devolver(req, res, headers, r);
    } catch (e) {
      const c = e.codigo || 502;
      const msg = c === 503 ? 'A Fábrica está offline no momento.' : c === 429 ? 'Muitos pedidos ao mesmo tempo.' : c === 504 ? 'A Fábrica demorou a responder.' : 'Falha ao buscar a página.';
      texto(res, headers, c, msg);
    }
  }

  return { instalar, atender, estado, online };
}
