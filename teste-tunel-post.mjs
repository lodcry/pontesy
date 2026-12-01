// Teste do POST no tunel: sobe o server.js local, finge ser o Termux e confere repasse, limites e erros.
// Uso: node teste-tunel-post.mjs (dentro de pontesyfabrica/)
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const PORTA = 3900 + Math.floor(Math.random() * 90);
const TOKEN = 'segredo-de-teste';
const filho = spawn(process.execPath, ['server.js'], {
  cwd: dir, stdio: 'ignore',
  env: { ...process.env, SYNAPSE_TOKEN: TOKEN, PORT: String(PORTA), HOST: '127.0.0.1', TUNEL_POST_POR_MIN: '8' },
});
const base = 'http://127.0.0.1:' + PORTA;
const esperar = ms => new Promise(r => setTimeout(r, ms));
let n = 0;
const t = (nome, cond) => { assert.ok(cond, 'FALHOU: ' + nome); n++; console.log('ok - ' + nome); };
const post = (caminho, corpo, tipo = 'application/json') => fetch(base + caminho, { method: 'POST', headers: { 'Content-Type': tipo }, body: corpo });

try {
  for (let i = 0; i < 40; i++) { try { const r = await fetch(base + '/saude'); if (r.ok) break; } catch {} await esperar(200); }

  let r = await post('/p/demo/api/partidas', '{}');
  t('offline devolve 503 em JSON', r.status === 503 && String((await r.json()).erro || '').length > 0);

  const ws = new WebSocket('ws://127.0.0.1:' + PORTA + '/tunel', { headers: { Authorization: 'Bearer ' + TOKEN } });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  const recebidos = [];
  ws.on('message', d => {
    const m = JSON.parse(d.toString());
    if (m.tipo !== 'http') return;
    recebidos.push(m);
    ws.send(JSON.stringify({ id: m.id, resultado: {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8', 'set-cookie': 'x=1' },
      corpo: Buffer.from(JSON.stringify({ ok: true, eco: m.caminho })).toString('base64'),
    } }));
  });
  await esperar(200);

  const corpo = JSON.stringify({ jogadorId: 'a', anguloGraus: 45, forca: 80 });
  r = await post('/p/demo/api/partidas/1/disparar?x=1', corpo);
  const j = await r.json();
  t('POST em /api passa pelo tunel', r.status === 200 && j.ok === true && j.eco === '/api/partidas/1/disparar?x=1');
  const m = recebidos[recebidos.length - 1];
  t('Fabrica recebe metodo POST e corpo intacto', m.metodo === 'POST' && m.content_type === 'application/json' && Buffer.from(m.corpo, 'base64').toString() === corpo);
  t('set-cookie nao vaza no POST', r.headers.get('set-cookie') === null);

  const antes = recebidos.length;
  r = await post('/p/demo/segredo', '{}');
  t('POST fora de /api = 404 e nao chega a Fabrica', r.status === 404 && recebidos.length === antes);
  r = await post('/p/demo/api/partidas', 'a=1', 'text/plain');
  t('POST sem JSON = 415', r.status === 415 && recebidos.length === antes);
  r = await post('/p/DEMO/api/partidas', '{}');
  t('slug invalido no POST = 404', r.status === 404 && recebidos.length === antes);
  r = await post('/p/demo/api/partidas', JSON.stringify({ lixo: 'x'.repeat(20000) }));
  t('corpo acima de 16 KB = 413', r.status === 413 && recebidos.length === antes);

  r = await fetch(base + '/p/demo/api/lista');
  t('GET continua passando', r.status === 200);
  r = await fetch(base + '/a/mcp1/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  t('MCP continua protegido (401 sem token)', r.status === 401);

  const cod = [];
  for (let i = 0; i < 8; i++) cod.push((await post('/p/demo/api/partidas', '{}')).status);
  t('limite por IP devolve 429', cod[0] === 200 && cod[cod.length - 1] === 429);

  console.log('TUDO CERTO: ' + n + ' verificacoes');
} catch (e) {
  console.error(String(e.message || e));
  process.exitCode = 1;
} finally {
  filho.kill();
  setTimeout(() => process.exit(process.exitCode || 0), 100);
}
